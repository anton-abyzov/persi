import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@specweave-studio/contracts";
import type { ReactElement, ReactNode } from "react";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const here = EnvironmentId.make("env-here");
const there = EnvironmentId.make("env-there");
const runtime = vi.hoisted(() => ({
  here: null as string | null,
  projects: [] as unknown[],
  live: new Set<string>(),
  navigate: vi.fn(),
  dialog: null as null | {
    source: { id: string };
    destinationEnvironmentId: string;
    onOpenChange: (open: boolean) => void;
    onAdded: (target: unknown) => void;
  },
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => runtime.navigate,
}));
vi.mock("../chat/AddToMachineDialog", () => ({
  AddToMachineDialog: (props: NonNullable<typeof runtime.dialog>) => {
    runtime.dialog = props;
    return <div data-dialog />;
  },
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => runtime.projects,
  readProject: (ref: { readonly environmentId: string; readonly projectId: string }) =>
    (runtime.projects as EnvironmentProject[]).find(
      (item) => item.environmentId === ref.environmentId && item.id === ref.projectId,
    ) ?? null,
  useServerConfigs: () => new Map(),
  useEnvironmentShellLive: (environmentId: string | null) =>
    environmentId !== null && runtime.live.has(environmentId),
}));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => runtime.here }));
vi.mock("../ui/menu", () => ({
  Menu: ({ children }: { children?: ReactNode }) => <div data-menu>{children}</div>,
  MenuTrigger: ({ children }: { children?: ReactNode }) => (
    <button type="button">{children}</button>
  ),
  MenuPopup: ({ children }: { children?: ReactNode }) => <ul>{children}</ul>,
  MenuItem: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <li>
      <button type="button" data-item onClick={onClick}>
        {children}
      </button>
    </li>
  ),
}));

import { AddProjectToMachine, AddProjectToMachineDialog } from "./AddProjectToMachine";

const project = (title: string, env: EnvironmentId = here, logicalId?: string) =>
  ({
    environmentId: env,
    id: `p-${title}` as ProjectId,
    title,
    workspaceRoot: `/Users/a/${title}`,
    workspaceSettings: {
      kind: "code",
      ...(logicalId
        ? {
            logicalProject: {
              id: logicalId,
              title,
              coordinatorId: "coord",
              members: [],
            },
          }
        : {}),
    },
  }) as unknown as EnvironmentProject;

let view: ReactTestRenderer | null = null;
async function mount(node: ReactElement) {
  await act(async () => {
    view = create(node);
  });
  return view!;
}
const prompts = () => view!.root.findAllByProps({ "data-testid": "add-project-to-machine" });
const dialogs = () => view!.root.findAllByProps({ "data-dialog": true });

afterEach(async () => {
  if (view) await act(async () => view!.unmount());
  view = null;
  runtime.here = null;
  runtime.projects = [];
  runtime.live = new Set();
  runtime.dialog = null;
  runtime.navigate.mockReset();
});

describe("Add a project to a joined machine", () => {
  it("hands the chosen project and the machine to the page", async () => {
    runtime.here = here;
    runtime.projects = [project("specweave")];
    runtime.live = new Set([here, there]);
    const onChoose = vi.fn();
    await mount(<AddProjectToMachine environmentId={there} name="M5" onChoose={onChoose} />);
    expect(prompts()).toHaveLength(1);
    await act(async () => view!.root.findByType("button").props.onClick());
    expect(onChoose).toHaveBeenCalledExactlyOnceWith({
      environmentId: there,
      source: runtime.projects[0],
    });
  });

  it("opens the add dialog for the page's target, closes it, and opens the added machine copy", async () => {
    const onClose = vi.fn();
    await mount(<AddProjectToMachineDialog target={null} onClose={onClose} />);
    expect(dialogs()).toHaveLength(0);
    const sourceProj = project("specweave", here, "logical-1");
    const destProj = project("specweave", there, "logical-1");
    runtime.projects = [sourceProj, destProj];
    const target = { environmentId: there, source: sourceProj };
    await act(async () =>
      view!.update(<AddProjectToMachineDialog target={target} onClose={onClose} />),
    );
    expect(dialogs()).toHaveLength(1);
    expect(runtime.dialog?.source.id).toBe("p-specweave");
    expect(runtime.dialog?.destinationEnvironmentId).toBe(there);

    // Staying open is not a close; only a dismissal or a finished add is.
    await act(async () => runtime.dialog!.onOpenChange(true));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => runtime.dialog!.onOpenChange(false));
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () =>
      runtime.dialog!.onAdded({ environmentId: there, projectId: destProj.id }),
    );
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(runtime.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/projects/$projectKey",
        params: { projectKey: "logical-project:logical-1" },
      }),
    );
  });

  it("says nothing until both machines' project lists are in", async () => {
    runtime.here = here;
    runtime.projects = [];
    const prompt = <AddProjectToMachine environmentId={there} name="M5" onChoose={vi.fn()} />;
    runtime.live = new Set([here]);
    await mount(prompt);
    expect(prompts()).toHaveLength(0);
    runtime.live = new Set([there]);
    await act(async () =>
      view!.update(<AddProjectToMachine environmentId={there} name="M5" onChoose={vi.fn()} />),
    );
    expect(prompts()).toHaveLength(0);
    runtime.live = new Set([here, there]);
    await act(async () =>
      view!.update(<AddProjectToMachine environmentId={there} name="M5" onChoose={vi.fn()} />),
    );
    expect(prompts()).toHaveLength(1);
  });

  it("offers nothing for this machine itself, or while this machine is unknown", async () => {
    runtime.projects = [project("specweave")];
    runtime.live = new Set([here, there]);
    runtime.here = here;
    await mount(<AddProjectToMachine environmentId={here} name="M4" onChoose={vi.fn()} />);
    expect(view!.toJSON()).toBeNull();
    runtime.here = null;
    await act(async () =>
      view!.update(<AddProjectToMachine environmentId={there} name="M5" onChoose={vi.fn()} />),
    );
    expect(view!.toJSON()).toBeNull();
  });
});
