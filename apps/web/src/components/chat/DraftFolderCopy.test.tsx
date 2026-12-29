// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EnvironmentId } from "@specweave-studio/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  projects: [] as any[],
  live: true,
  /** The machines that can link; both by default. */
  linkable: ["m1", "studio-host"],
  handoff: null as any,
  link: null as any,
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => state.projects,
  useEnvironmentShellLive: () => state.live,
}));
vi.mock("../../hooks/useScratchProject", () => ({
  useScratchProject: () => ({ scratchWorkspaceRootFor: (id: string) => `/scratch/${id}` }),
}));
vi.mock("../settings/useNamedEnvironments", () => ({
  useNamedEnvironments: () => ({
    environments: ["m1", "studio-host"].map((id) => ({
      environmentId: id,
      label: id,
      serverConfig: {
        environment: {
          capabilities: { projectLink: true, equalCoordinators: state.linkable.includes(id) },
        },
      },
    })),
  }),
}));
vi.mock("../studio/ProjectMachineHandoff", () => ({
  ProjectMachineHandoff: (props: any) => {
    state.handoff = props;
    return <div data-copy-review={props.openRequest.machine} />;
  },
}));
vi.mock("../studio/ProjectLinkDialog", () => ({
  ProjectLinkDialog: (props: any) => {
    state.link = props;
    return <div data-link-dialog={props.initialCandidate.projectId} />;
  },
}));
import { DraftFolderCopy } from "./DraftFolderCopy";

const m1 = EnvironmentId.make("m1");
/** Every project is created with an identity of its own that lists only itself. */
const project = (
  environmentId: string,
  id: string,
  over: { title?: string; workspaceRoot?: string; logical?: string; members?: string[] } = {},
) => ({
  environmentId,
  id,
  title: over.title ?? id,
  workspaceRoot: over.workspaceRoot ?? `/${environmentId}/${id}`,
  workspaceSettings: {
    logicalProject: {
      id: over.logical ?? `logical:${id}`,
      members: (over.members ?? [id]).map((projectId) => ({ environmentId, projectId })),
    },
  },
});
const source = project("studio-host", "notes", { title: "Release notes" });

let root: Root;
let container: HTMLDivElement;
const onClose = vi.fn();
const onLinked = vi.fn();
const render = () =>
  act(async () =>
    root.render(
      <DraftFolderCopy
        project={source as never}
        machine={m1}
        seq={1}
        onClose={onClose}
        onLinked={onLinked}
      />,
    ),
  );
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => node.textContent === label,
  )!;
const shown = (selector: string) => document.querySelector(selector) !== null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  state.projects = [source];
  state.live = true;
  state.linkable = ["m1", "studio-host"];
  state.handoff = null;
  state.link = null;
  onClose.mockClear();
  onLinked.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it("asks before copying when a project there could be this one, and links the pick", async () => {
  state.projects.push(
    project("m1", "same-name", { title: "Release notes" }),
    project("m1", "other"),
    project("m1", "shared", { members: ["shared", "elsewhere"] }),
  );
  await render();
  expect(shown("[data-copy-review]")).toBe(false);
  expect(document.body.textContent).toContain("/m1/same-name");
  expect(document.body.textContent).toContain("/m1/other");
  // A copy that belongs to another shared project cannot be linked.
  expect(document.body.textContent).not.toContain("/m1/shared");
  // A matching name is not proof: nothing is picked for the person.
  expect(button("Link").disabled).toBe(true);
  await act(async () => document.querySelectorAll<HTMLElement>('[role="radio"]')[1]!.click());
  await act(async () => button("Link").click());
  expect(state.link.initialCandidate).toEqual({ environmentId: "m1", projectId: "other" });
  expect(shown("[data-copy-review]")).toBe(false);
  await act(async () => state.link.onLinked());
  expect(onLinked).toHaveBeenCalledWith({ environmentId: "m1", projectId: "other" });
});

it("waits for the machine's projects before deciding there is nothing to link", async () => {
  state.live = false;
  await render();
  expect(shown('[data-testid="folder-copy-checking"]')).toBe(true);
  expect(shown("[data-copy-review]")).toBe(false);
  state.projects = [...state.projects, project("m1", "other")];
  state.live = true;
  await render();
  expect(document.body.textContent).toContain("/m1/other");
  expect(shown("[data-copy-review]")).toBe(false);
});

it("copies the folder only once the person says none of them is this project", async () => {
  state.projects.push(project("m1", "other"));
  await render();
  await act(async () => button("Copy the folder").click());
  expect(state.handoff.openRequest).toMatchObject({ mode: "copy", machine: "m1" });
  expect(state.link).toBeNull();
});

it("copies at once with nothing to link there, and stays on the copy once it lands", async () => {
  await render();
  expect(shown("[data-copy-review]")).toBe(true);
  // The running copy registers its own project before it is linked.
  state.projects = [...state.projects, project("m1", "copied")];
  await render();
  expect(shown("[data-copy-review]")).toBe(true);
  expect(shown('[role="radio"]')).toBe(false);
});

it.each([
  { old: "m1", linkable: ["studio-host"] },
  { old: "studio-host", linkable: ["m1"] },
])("copies nothing while $old is too old to link the copy", async ({ old, linkable }) => {
  state.linkable = linkable;
  await render();
  expect(document.body.textContent).toContain(`Update Persi on ${old} to link projects.`);
  expect(shown("[data-copy-review]")).toBe(false);
  state.linkable = ["m1", "studio-host"];
  await render();
  expect(shown("[data-copy-review]")).toBe(true);
});
