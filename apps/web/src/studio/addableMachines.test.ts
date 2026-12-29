import { describe, expect, it } from "vite-plus/test";

import { addableMachineIds, projectFoldersElsewhere } from "./addableMachines";

const identity = { canonicalKey: "example.com/acme/atlas", rootPath: "/work/atlas" };
const project = (
  environmentId: string,
  id: string,
  over: {
    root?: string;
    logical?: string;
    members?: string[];
    repository?: string;
    /** The repository's root, when it is not the folder; null when the record has none. */
    repositoryRoot?: string | null;
  } = {},
) =>
  ({
    environmentId,
    id,
    workspaceRoot: over.root ?? "/work/atlas",
    repositoryIdentity: {
      ...identity,
      canonicalKey: over.repository ?? identity.canonicalKey,
      rootPath:
        over.repositoryRoot === null
          ? undefined
          : (over.repositoryRoot ?? over.root ?? identity.rootPath),
    },
    workspaceSettings: over.logical
      ? {
          logicalProject: {
            id: over.logical,
            members: (over.members ?? []).map((member) => ({ environmentId: member })),
          },
          coordinatorBinding: { state: "active", epoch: 0 },
        }
      : null,
  }) as never;

describe("addableMachineIds", () => {
  const shown = project("laptopE", "p4", { logical: "L", members: ["laptopE", "rackF", "kioskD"] });
  const projects = [
    shown,
    project("rackF", "p5", { logical: "L" }),
    // The same repository, not linked: the machine has the project.
    project("shelfG", "pm", { root: "/srv/atlas" }),
    // Another repository on a machine without the project.
    project("deskB", "other", { root: "/work/notes", repository: "example.com/acme/notes" }),
  ];

  it("offers only a machine with no folder of the project and no membership", () => {
    expect(
      addableMachineIds({
        project: shown,
        machineIds: ["laptopE", "rackF", "shelfG", "deskB", "kioskD"],
        projects,
      }),
    ).toEqual(["deskB"]);
  });

  it("never offers a member this window has not loaded", () => {
    // kioskD is a member the project names: it has the project though no folder is loaded here.
    expect(addableMachineIds({ project: shown, machineIds: ["kioskD"], projects })).toEqual([]);
  });

  it("offers a machine that has only another folder of the same repository", () => {
    const web = project("laptopE", "web", {
      root: "/work/mono/apps/web",
      repositoryRoot: "/work/mono",
    });
    const on = (environmentId: string, place: string, repositoryRoot: string | null) =>
      project(environmentId, environmentId, { root: `/srv/mono/${place}`, repositoryRoot });
    expect(
      addableMachineIds({
        project: web,
        machineIds: ["rackF", "shelfG", "deskB"],
        projects: [
          web,
          on("rackF", "apps/api", "/srv/mono"),
          on("shelfG", "apps/web", "/srv/mono"),
          // Its place is unknown, so it may be the project: no second copy is offered.
          on("deskB", "apps/web", null),
        ],
      }),
    ).toEqual(["rackF"]);
  });

  it("counts a linked folder whose repository reads differently, and no handoff scratch folder", () => {
    const linked = project("rackF", "p5", { logical: "L", repository: "example.com/fork/atlas" });
    const scratch = project("deskB", "machine-handoff:x", { logical: "L" });
    expect(projectFoldersElsewhere(shown, [shown, linked, scratch])).toEqual([linked]);
  });
});
